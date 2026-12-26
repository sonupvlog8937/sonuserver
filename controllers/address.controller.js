import AddressModel from "../models/address.model.js";
import UserModel from "../models/user.model.js";

const VALID_ADDRESS_TYPES = ["Home", "Work", "Office", "Other"];
const normalizeAddressType = (value) => {
    const raw = String(value || "").trim().toLowerCase();
    const matched = VALID_ADDRESS_TYPES.find((t) => t.toLowerCase() === raw);
    return matched || "Home";
};

export const addAddressController = async (request, response) => {

    try {
        const { address_line1, city, state, pincode, country, mobile, userId, landmark, addressType, latitude, longitude } = request.body;
        const resolvedUserId = request.userId || userId;
        const normalizedAddressType = normalizeAddressType(addressType);


        // if (!address_line1 || city || state || pincode || country || mobile || userId) {
        //     return response.status(500).json({
        //         message: "Please provide all the fields",
        //         error: true,
        //         success: false
        //     })
        // }


        const address = new AddressModel({
            address_line1,
            city,
            state,
            pincode,
            country,
            mobile,
            userId: resolvedUserId,
            landmark,
            addressType: normalizedAddressType,
            latitude,
            longitude,
        })

        const savedAddress = await address.save();

        await UserModel.updateOne({ _id: resolvedUserId }, {
            $addToSet: {
                address_details: savedAddress?._id
            }
        })


        return response.status(200).json({
            data: savedAddress,
            message: "Address add successfully",
            error: false,
            success: true
        })




    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }

}


export const getAddressController = async (request, response) => {
    try {
        const address = await AddressModel.find({ userId: request?.query?.userId });

        if (!address) {
            return response.status(404).json({
                error: true,
                success: false,
                message: "address not found"
            })
        }

        else {
            return response.status(200).json({
                error: false,
                success: true,
                data: address
            })
        }

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}


export const deleteAddressController = async (request, response) => {
    try {
        const userId = request.userId // middleware
        const _id = request.params.id

        if(!_id){
            return response.status(400).json({
                message : "Provide _id",
                error : true,
                success : false
            })
          }


          const deleteItem  = await AddressModel.deleteOne({_id : _id, userId : userId })

          if(!deleteItem){
            return response.status(404).json({
                message:"The address in the database is not found",
                error:true,
                success:false
            })
          }

          await UserModel.updateOne(
            { _id: userId },
            { $pull: { address_details: _id } }
          )
          

          return response.json({
            message : "address remove",
            error : false,
            success : true,
            data : deleteItem
          })


    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}


export const getSingleAddressController = async (request, response) => {
        try {
            const id = request.params.id;

              const address = await AddressModel.findOne({_id:id}) ;

              if(!address){
                return response.status(404).json({
                    message: "Address not found ",
                    error: true,
                    success: false
                })
              }


              return response.status(200).json({
                error: false,
                success: true,
                address:address
            })

        } catch (error) {
            return response.status(500).json({
                message: error.message || error,
                error: true,
                success: false
            })
        }
}





export async function editAddress(request, response) {
    try {

        const id  = request.params.id;

        const { address_line1, city, state, pincode, country, mobile, userId, landmark, addressType, latitude, longitude } = request.body;
        const normalizedAddressType = normalizeAddressType(addressType);


        const address = await AddressModel.findByIdAndUpdate(
            id,
            {
                address_line1: address_line1,
                city: city,
                state: state,
                pincode: pincode,
                country: country,
                mobile: mobile,
                landmark: landmark,
                addressType: normalizedAddressType,
                latitude: latitude,
                longitude: longitude
            },
            { new: true, runValidators: true }
        )

        if (!address) {
            return response.status(404).json({
                message: "Address not found",
                error: true,
                success: false
            })
        }

        return response.json({
            message: "Address Updated successfully",
            error: false,
            success: true,
            address: address
        })

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}