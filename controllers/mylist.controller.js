import mongoose from 'mongoose';
import MyListModel from '../models/myList.modal.js';
import ProductModel from '../models/product.modal.js';

export const addToMyListController = async (request, response) => {
    try {

        const userId = request.userId //middleware
        const {
            productId,
            productTitle,
            image,
            rating,
            price,
            oldPrice,
            brand,
            discount,
            size,
            weight,
            ram,
            color,
            colorCode,
            selectedOptions,
        } = request.body;


        const item = await MyListModel.findOne({
            userId:userId,
            productId:productId
        })


        if(item){
            return response.status(400).json({
                message: "Item already in my list"
            })
        }

        const myList = new MyListModel({
            productId,
            productTitle,
            image,
            rating,
            price,
            oldPrice,
            brand,
            discount,
            size,
            weight,
            ram,
            color,
            colorCode,
            selectedOptions: selectedOptions || {},
            userId
        })


        const save  = await myList.save();

        return response.status(200).json({
            error:false,
            success:true,
            message:"The product saved in the my list",
        })

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}


export const deleteToMyListController = async (request, response) => {
    try {
        const userId = request.userId; // middleware
        const { id } = request.params;

        console.log("🗑️ Delete wishlist request - userId:", userId, "itemId:", id);

        const myListItem = await MyListModel.findOne({
            _id: id,
            userId: userId
        });

        if(!myListItem){
            console.log("❌ Wishlist item not found");
            return response.status(404).json({
                error:true,
                success:false,
                message:"The item with this given id was not found"
            })
        }


        const deletedItem = await MyListModel.deleteOne({
            _id: id,
            userId: userId
        });

        console.log("💝 Delete result:", deletedItem);

        if(deletedItem.deletedCount === 0){
            return response.status(404).json({
                error:true,
                success:false,
                message:"The item could not be deleted"
            })
        }


        return response.status(200).json({
            error:false,
            success:true,
            message:"The item removed from My List"
        })
        
    } catch (error) {
        console.error("❌ Delete wishlist error:", error);
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}


export const getMyListController = async (request, response) => {
    try {
        
        const userId = request.userId;

        const myListItems = await MyListModel.find({
            userId:userId
        }).lean();

        const validProductIds = [
            ...new Set(
                myListItems
                    .map((item) => String(item.productId || "").trim())
                    .filter((id) => mongoose.Types.ObjectId.isValid(id))
            )
        ];

        const liveProductMap = new Map();
        if (validProductIds.length > 0) {
            const objectIds = validProductIds.map((id) => new mongoose.Types.ObjectId(id));
            const liveProducts = await ProductModel.find({
                _id: { $in: objectIds }
            })
                .select("_id badge countInStock numReviews rating isSponsored")
                .lean();

            for (const p of liveProducts) {
                liveProductMap.set(String(p._id), p);
            }
        }

        const enrichedItems = myListItems.map((item) => {
            const live = liveProductMap.get(String(item.productId || "").trim());
            return {
                ...item,
                badge: typeof live?.badge === "string" ? live.badge.trim() : "",
                countInStock: live?.countInStock,
                numReviews: Number(live?.numReviews || 0),
                isSponsored: Boolean(live?.isSponsored),
                rating: Number(live?.rating) > 0 ? Number(live.rating) : Number(item.rating || 0)
            };
        });

        response.set("Cache-Control", "no-store");
        return response.status(200).json({
            error:false,
            success:true,
            data:enrichedItems
        })

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}
